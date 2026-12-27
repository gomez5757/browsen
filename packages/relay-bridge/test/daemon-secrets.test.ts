import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { PROTOCOL_VERSION } from '@browsen/core-protocol';
import { connectBridge } from '@browsen/native-host';
import type { BridgePeer, TransportOptions } from '@browsen/native-host';
import { expect, it, vi } from 'vitest';
import { compileWindowsHelper } from '../../native-host/src/windows.js';
import { BitwardenSession, type BitwardenRunner } from '../src/auth/bitwarden.js';
import { normalizeLoginOrigin, type CredentialVault } from '../src/auth/vault.js';
import { startDaemon } from '../src/daemon.js';
import { createDpapiCodec } from '../src/security/dpapi.js';
import { ownershipHandshake } from '../../cli-mcp/src/agent-space.js';

const version = {
  minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] },
};

async function receive(peer: BridgePeer) {
  const timer = setTimeout(() => peer.close(), 10_000);
  try {
    let message = await peer.messages.next();
    while (message.value?.type === 'host:site-policy') message = await peer.messages.next();
    expect(message.done).toBe(false);
    return message.value;
  } finally {
    clearTimeout(timer);
  }
}

async function openPeer(options: TransportOptions, role: BridgePeer['role'] = 'cli', mode: BridgePeer['maxMode'] = 'interactive') {
  const peer = await connectBridge({ ...options, role, mode });
  await peer.send(role === 'cli' ? ownershipHandshake : version);
  expect(await receive(peer)).toMatchObject({ ok: true });
  return peer;
}

it('moves secrets through the daemon without any value reaching replies, errors or the activity log', async () => {
  const sandbox = realpathSync.native(await mkdtemp(join(tmpdir(), 'browsen-secrets-bridge-')));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  const home = join(sandbox, 'home');
  const project = join(home, 'proyecto');
  mkdirSync(project, { recursive: true });
  const envFile = join(project, '.env');
  writeFileSync(envFile, 'STRIPE_KEY=sk_test_FROMFILE123\n');
  // A key typed on a site before the restart is still hidden (found by the tester on 2026-12-25).
  const earlier = join(project, '.env.earlier');
  writeFileSync(earlier, 'EARLIER_KEY="typed before the restart"\n');
  mkdirSync(join(home, '.browsen'));
  writeFileSync(join(home, '.browsen', 'secret-sites.json'), JSON.stringify({
    [`${process.platform === 'win32' ? earlier.toLowerCase() : earlier}|EARLIER_KEY`]: ['https://site.test'], 'gone|KEY': [], broken: 3 }));
  // Like the real vault, only https and http://localhost sites can be stored.
  const vault = { upsert: vi.fn((login: { origin: string }) => { normalizeLoginOrigin(login.origin); return { id: 'saved' }; }) };
  const bwCalls: { args: readonly string[]; input: string | undefined }[] = [];
  const bitwardenRunner: BitwardenRunner = async (args, input) => {
    bwCalls.push({ args, input });
    return args[0] === 'status' ? '{"status":"locked"}' : '';
  };
  const bitwardenSession = new BitwardenSession(join(sandbox, 'bitwarden.session'), createDpapiCodec({ testMode: true }));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon({ ...options, secretsHome: home, credentialVault: vault as unknown as CredentialVault,
      bitwardenRunner, bitwardenSession });
    try {
      const extension = await openPeer(options, 'extension');
      const cli = await openPeer(options);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids, browser: 'chrome' });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }).toMatchObject({ result: { connectedExtensions: 1 } });
      for (const id of [7, 9]) {
        const requestId = randomUUID();
        await cli.send({ type: 'cli:exec', action: 'tabs.open', requestId, mode: 'interactive',
          args: { url: 'https://site.test/registro', reuseExisting: false } });
        const open = await receive(extension);
        expect(open).toMatchObject({ action: 'tabs.open', ownerId: expect.any(String) });
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: open.requestId, ok: true, result: { id } });
        expect(await receive(cli)).toMatchObject({ requestId, ok: true, result: { id } });
      }
      const run = async (steps: object[], result: (args: { steps: Record<string, unknown>[] }) => object, ok = true) => {
        const requestId = randomUUID();
        await cli.send({ type: 'cli:tool', requestId, name: 'browsen_run', mode: 'interactive', arguments: { tabId: 7, steps } });
        let outbound = await receive(extension);
        if (outbound.action === 'tabs.list') {
          await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true,
            result: [{ id: 7, url: 'https://site.test/registro' }] });
          outbound = await receive(extension);
        }
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok,
          ...(ok ? { result: result(outbound.args) } : { error: String((result(outbound.args) as { error: string }).error) }) });
        return { outbound, reply: await receive(cli) };
      };

      // An API key read from the page goes to the .env file; the reply only describes it.
      const key = 'sk-proj-BRIDGEKEY0123456789';
      const saved = await run([{ do: 'read', ref: 'e3', saveSecret: { name: 'OPENAI_API_KEY', envFile } }], () => ({
        ok: true, results: [{ step: 0, do: 'read', ok: true, text: key }], steps: [{ index: 0, do: 'read', ok: true, value: key }],
        tree: { text: `[e3] textbox "API key" = "${key}"` },
      }));
      expect(saved.outbound.args.steps).toEqual([{ do: 'read', ref: 'e3',
        __daemon: { secret: `OPENAI_API_KEY -> proyecto${sep}.env`, log: 'Guardar clave OPENAI_API_KEY' } }]);
      expect(saved.reply.result.results).toEqual([{ step: 0, do: 'read', ok: true,
        secret: { name: 'OPENAI_API_KEY', envFile, length: key.length, starts: 'sk-p' } }]);
      expect(JSON.stringify(saved.reply)).not.toContain(key);
      expect(readFileSync(envFile, 'utf8')).toBe(`STRIPE_KEY=sk_test_FROMFILE123\nOPENAI_API_KEY=${key}\n`);

      // The same value stays hidden in later replies and errors from any tab.
      const treeId = randomUUID();
      await cli.send({ type: 'cli:tool', requestId: treeId, name: 'browsen_tree', mode: 'strict_read', arguments: { tabId: 9 } });
      const tree = await receive(extension);
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: tree.requestId, ok: true, result: { text: `key ${key} end, typed before the restart` } });
      expect(await receive(cli)).toMatchObject({ requestId: treeId, result: { text: 'key [REDACTED] end, [REDACTED]' } });
      const failed = await run([{ do: 'click', ref: 'e1' }], () => ({ error: `FAILED near ${key}` }), false);
      expect(failed.reply).toMatchObject({ ok: false });
      expect(JSON.stringify(failed.reply)).not.toContain(key);

      // A key from the file is typed into the site; the agent never sends or receives it.
      const typed = await run([{ do: 'fill', ref: 'e4', fromEnv: { name: 'STRIPE_KEY', envFile } }], args => ({
        ok: true, results: [{ step: 0, do: 'fill', ok: true, filled: true, origin: 'https://site.test', echo: args.steps[0]!.value }],
      }));
      expect(typed.outbound.args.steps[0]).toMatchObject({ value: 'sk_test_FROMFILE123',
        __daemon: { secret: expect.stringMatching(/^STRIPE_KEY \(.+\) -> $/), host: true } });
      expect(JSON.stringify(typed.reply)).not.toContain('sk_test_FROMFILE123');

      // A new account: same password twice, saved to the vault; Bitwarden is locked.
      const account = await run([
        { do: 'fill', ref: 'e1', newPassword: { username: 'ana' } }, { do: 'fill', ref: 'e2', samePassword: true },
      ], () => ({ ok: true, results: [
        { step: 0, do: 'fill', ok: true, filled: true, origin: 'https://site.test' },
        { step: 1, do: 'fill', ok: true, filled: true, origin: 'https://site.test' },
      ] }));
      const password = account.outbound.args.steps[0]!.value as string;
      expect(account.outbound.args.steps[1]!.value).toBe(password);
      expect(account.reply.result.account).toEqual({ username: 'ana', savedIn: ['browsen_vault'], bitwarden: 'BITWARDEN_LOCKED' });
      expect(JSON.stringify(account.reply)).not.toContain(password);
      // Saved once before the steps ran (in case the run is lost) and again with the filled frame's origin.
      expect(vault.upsert).toHaveBeenCalledTimes(2);
      for (const [saved] of vault.upsert.mock.calls) expect(saved).toMatchObject({ origin: 'https://site.test', username: 'ana', password });
      for (const call of bwCalls) expect(call.args.join(' ')).not.toContain(password);

      // A site the vault cannot store gets no password typed at all.
      const refusedId = randomUUID();
      await cli.send({ type: 'cli:tool', requestId: refusedId, name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps: [{ do: 'fill', ref: 'e1', newPassword: { username: 'ana' } }] } });
      const listing = await receive(extension);
      expect(listing.action).toBe('tabs.list');
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: listing.requestId, ok: true,
        result: [{ id: 7, url: 'http://10.0.0.5/registro' }] });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: refusedId, ok: false, error: 'NEW_PASSWORD_NOT_SAVED' });

      // Invalid targets fail before the extension sees anything.
      const invalidId = randomUUID();
      await cli.send({ type: 'cli:tool', requestId: invalidId, name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps: [{ do: 'read', ref: 'e1', saveSecret: { name: 'KEY', envFile: join(sandbox, '.env') } }] } });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: invalidId, ok: false, error: 'INVALID_SECRET_TARGET' });

      // The activity log names the keys only.
      const dir = join(options.root, 'registro');
      const log = readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => readFileSync(join(dir, name), 'utf8')).join('');
      expect(log).toContain('Guardar clave OPENAI_API_KEY"');
      expect(log).toContain('Escribir la clave STRIPE_KEY"');
      expect(log).toContain('Rellenar contraseña nueva, Repetir contraseña nueva');
      for (const value of [key, 'sk_test_FROMFILE123', password]) expect(log).not.toContain(value);

      // Only an interactive CLI peer can hand over or forget the Bitwarden session.
      const reader = await openPeer(options, 'cli', 'strict_read');
      const denied = randomUUID();
      await reader.send({ type: 'cli:bitwarden', requestId: denied, session: 'bw-session-key' });
      expect(await receive(reader)).toMatchObject({ ok: false, error: 'ACTION_NOT_ALLOWED' });
      expect(bitwardenSession.get()).toBeUndefined();
      const stored = randomUUID();
      await cli.send({ type: 'cli:bitwarden', requestId: stored, session: 'bw-session-key' });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: stored, ok: true, result: { saved: true } });
      expect(bitwardenSession.get()).toBe('bw-session-key');
      const forgotten = randomUUID();
      await cli.send({ type: 'cli:bitwarden', requestId: forgotten, session: null });
      expect(await receive(cli)).toMatchObject({ ok: true, result: { saved: false } });
      expect(bitwardenSession.get()).toBeUndefined();
      reader.close();
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}, 30_000);
